import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { jsPDF } from 'jspdf';

const id = '11111111-1111-4111-8111-111111111111';
const broker = { normalizedEmail: 'broker@example.test', brokerEmail: 'broker@example.test' };
const baseRow = () => ({ id, submission_id: 'ROA-11111111-1111-4111-8111-111111111111',
  advisor_email: broker.normalizedEmail, kind: 'banking', signer_name: 'Synthetic Client',
  signer_email: 'client@example.test', status: 'draft', source_path: `followups/${id}/source.pdf`,
  source_sha256: 'a'.repeat(64), source_size: 600, updated_at: new Date(0).toISOString(),
  proof_access_hash: createHash('sha256').update('0123456789ABCDEF').digest('hex') });
let row;
const mocks = vi.hoisted(() => ({
  create: vi.fn(), find: vi.fn(), distribute: vi.fn(), fields: vi.fn(), get: vi.fn(),
  update: vi.fn(), reserve: vi.fn(), owner: vi.fn(), attachProof: vi.fn(), sync: vi.fn(),
  invite: vi.fn(), uploadUrl: vi.fn(), download: vi.fn(),
}));
vi.mock('../api/_lib/auth.js', () => ({ requireAuthenticatedBroker: async () => broker }));
vi.mock('../api/_lib/documensoClient.js', () => ({
  isDocumensoConfigured: () => true,
  createFollowupEnvelope: mocks.create,
  findDocumensoEnvelopeByExternalId: mocks.find,
  distributeDocumensoEnvelope: mocks.distribute,
  addFollowupFields: mocks.fields,
  getDocumensoEnvelope: mocks.get,
}));
vi.mock('../api/_lib/followupRepo.js', () => ({
  isRequestId: value => value === '11111111-1111-4111-8111-111111111111',
  ownedFollowup: mocks.owner, reserveFollowupSend: mocks.reserve,
  updateFollowup: mocks.update, verifiedFollowupBytes: async () => Buffer.from('%PDF-' + 'x'.repeat(600)),
  publicFollowup: value => ({ id: value.id, status: value.status, proofReceived: Boolean(value.proof_path) }),
  hashAccessToken: token => createHash('sha256').update(token).digest('hex'),
  findFollowup: async () => row, followupPath: (requestId, name) => `followups/${requestId}/${name}`,
  storeProof: mocks.proofStore,
  attachProof: mocks.attachProof,
  signedUploadUrl: mocks.uploadUrl,
}));
vi.mock('../api/_lib/followupInvitation.js', () => ({
  sendBankingInvitation: mocks.invite,
  verifiedSigningUrl: value => value,
}));
vi.mock('../api/_lib/supabaseServer.js', () => ({ getServerSupabase: () => ({ from: () => ({
  update: patch => { row = { ...row, ...patch }; return { eq() { return this; },
    is() { return this; }, select() { return this; }, async maybeSingle() { return { data: { id }, error: null }; } }; },
}) }) }));
vi.mock('../api/_lib/followupCrm.js', () => ({ maybeSyncFollowupToCrm: mocks.sync }));
vi.mock('../api/_lib/submissionRepo.js', () => ({ downloadPdf: mocks.download }));

const send = (await import('../api/_followups/send.js')).default;
const proofModule = await import('../api/_followups/proof.js');
const proof = proofModule.default;

function res() { return { statusCode: 200, body: null, headers: {}, setHeader(key, value) { this.headers[key] = value; return this; },
  status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } }; }

beforeEach(() => {
  vi.clearAllMocks(); row = baseRow();
  process.env.HRS_ROA_PUBLIC_URL = 'https://roa.example.test';
  mocks.owner.mockImplementation(async () => ({ request: row, submission: {} }));
  mocks.reserve.mockImplementation(async () => { if (row.status !== 'draft') return null; row.status = 'sending'; return row; });
  mocks.update.mockImplementation(async (_id, patch) => { row = { ...row, ...patch }; return row; });
  mocks.get.mockImplementation(async () => ({ status: 'DRAFT', externalId: id, meta: {},
    recipients: [{ id: 1, email: row.signer_email, role: 'SIGNER', signingStatus: 'NOT_SIGNED' }],
    envelopeItems: [{ id: 'item_1' }] }));
  mocks.create.mockResolvedValue('envelope_1'); mocks.fields.mockResolvedValue('item_1');
  mocks.distribute.mockResolvedValue({ recipients: [{ email: 'client@example.test', signingUrl: 'https://documenso.example/sign/token' }] });
  mocks.invite.mockImplementation(async value => { row = { ...value, invitation_sent_at: new Date().toISOString() }; return row; });
  mocks.uploadUrl.mockResolvedValue('https://storage.example/upload');
  mocks.sync.mockImplementation(async value => value);
});

describe('follow-up API boundaries', () => {
  it('reserves one request and does not send a second invitation on retry', async () => {
    const first = res(); await send({ method: 'POST', body: { id } }, first);
    expect(first.statusCode).toBe(200);
    const second = res(); await send({ method: 'POST', body: { id } }, second);
    expect(second.statusCode).toBe(200);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.distribute).toHaveBeenCalledTimes(1);
    expect(mocks.distribute).toHaveBeenCalledWith(expect.objectContaining({ distributionMethod: 'NONE' }));
    expect(row.signing_url).toBe('https://documenso.example/sign/token');
    expect(mocks.invite).toHaveBeenCalledTimes(1);
  });

  it('locks an ambiguous provider timeout without issuing another invitation', async () => {
    mocks.create.mockRejectedValueOnce(new Error('timeout'));
    mocks.find.mockResolvedValueOnce(null);
    const first = res(); await send({ method: 'POST', body: { id } }, first);
    expect(first.statusCode).toBe(503);
    const second = res(); await send({ method: 'POST', body: { id } }, second);
    expect(second.statusCode).toBe(409);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it('does not email a signing link returned for a different recipient', async () => {
    mocks.distribute.mockResolvedValueOnce({ recipients: [{
      email: 'other@example.test', signingUrl: 'https://documenso.example/sign/wrong',
    }] });
    const response = res();
    await send({ method: 'POST', body: { id } }, response);
    expect(response.statusCode).toBe(502);
    expect(mocks.invite).not.toHaveBeenCalled();
  });

  it('denies a different broker before contacting Documenso', async () => {
    mocks.owner.mockResolvedValueOnce(null);
    const response = res(); await send({ method: 'POST', body: { id } }, response);
    expect(response.statusCode).toBe(404);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('accepts stored proof before signing only for the recipient session', async () => {
    row.status = 'pending'; row.envelope_id = 'envelope_1';
    row.proof_session_hash = createHash('sha256').update('test-session').digest('hex');
    row.proof_session_expires_at = new Date(Date.now() + 60000).toISOString();
    const bytes = Buffer.from(new jsPDF().output('arraybuffer'));
    const meta = { id, sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length, contentType: 'application/pdf' };
    const wrong = res(); await proof({ method: 'POST', headers: { cookie: 'hrs_banking_session=wrong' },
      body: { ...meta, action: 'prepare' } }, wrong);
    expect(wrong.statusCode).toBe(401);
    const prepared = res(); await proof({ method: 'POST', headers: { cookie: 'hrs_banking_session=test-session' },
      body: { ...meta, action: 'prepare' } }, prepared);
    expect(prepared.body.uploadUrl).toBe('https://storage.example/upload');
    mocks.download.mockResolvedValue(bytes);
    mocks.attachProof.mockImplementation(async (_id, value) => { row.proof_path = value.path; return row; });
    const finished = res(); await proof({ method: 'POST', headers: { cookie: 'hrs_banking_session=test-session' },
      body: { ...meta, action: 'finalize' } }, finished);
    expect(finished.statusCode).toBe(200);
    expect(finished.body.proofReceived).toBe(true);
    expect(row.proof_path).toContain(meta.sha256);
  });

  it('does not consume an email preview and only hands the frozen signer link to the started session', async () => {
    row.status = 'pending'; row.envelope_id = 'envelope_1';
    row.invitation_sent_at = new Date().toISOString();
    row.signing_url = 'https://documenso.example/sign/frozen-recipient';
    mocks.get.mockResolvedValue({ status: 'PENDING', externalId: id,
      recipients: [{ id: 1, email: row.signer_email, role: 'SIGNER', signingStatus: 'NOT_SIGNED' }] });
    const preview = res();
    await proof({ method: 'GET', query: { id }, headers: {} }, preview);
    expect(preview.statusCode).toBe(401);
    expect(row.invite_consumed_at).toBeUndefined();
    const started = res();
    await proof({ method: 'POST', body: { id, action: 'start', code: '0123456789ABCDEF' }, headers: {} }, started);
    expect(started.statusCode).toBe(200);
    const session = started.headers['Set-Cookie'].split(';')[0];
    const continued = res();
    await proof({ method: 'POST', body: { id, action: 'continue' }, headers: { cookie: session } }, continued);
    expect(continued.body.signingUrl).toBe(row.signing_url);
    const replay = res();
    await proof({ method: 'POST', body: { id, action: 'start', code: '0123456789ABCDEF' }, headers: {} }, replay);
    expect(replay.statusCode).toBe(404);
    mocks.get.mockResolvedValue({ status: 'PENDING', externalId: id,
      recipients: [{ id: 1, email: 'different@example.test', role: 'SIGNER', signingStatus: 'NOT_SIGNED' }] });
    const wrong = res();
    await proof({ method: 'POST', body: { id, action: 'continue' }, headers: { cookie: session } }, wrong);
    expect(wrong.statusCode).toBe(409);
  });

  it('rejects proof above the supported limit before creating an upload URL', async () => {
    row.status = 'pending';
    row.proof_session_hash = createHash('sha256').update('test-session').digest('hex');
    row.proof_session_expires_at = new Date(Date.now() + 60000).toISOString();
    const response = res();
    await proof({ method: 'POST', headers: { cookie: 'hrs_banking_session=test-session' },
      body: { id, action: 'prepare', sha256: 'a'.repeat(64), size: 5 * 1024 * 1024 + 1,
        contentType: 'image/jpeg' } }, response);
    expect(response.statusCode).toBe(400);
    expect(mocks.uploadUrl).not.toHaveBeenCalled();
  });

  it('accepts a synthetic phone photo at exactly 5 MiB after checking stored bytes', async () => {
    row.status = 'pending';
    row.proof_session_hash = createHash('sha256').update('test-session').digest('hex');
    row.proof_session_expires_at = new Date(Date.now() + 60000).toISOString();
    const original = readFileSync(new URL('./fixtures/phone-bank-proof.jpg', import.meta.url));
    const segments = [];
    let remaining = 5 * 1024 * 1024 - original.length;
    while (remaining) {
      let segmentSize = Math.min(65537, remaining);
      if (remaining - segmentSize > 0 && remaining - segmentSize < 4) {
        segmentSize -= 4 - (remaining - segmentSize);
      }
      const payload = segmentSize - 4;
      segments.push(Buffer.from([255, 254, (payload + 2) >> 8, (payload + 2) & 255]), Buffer.alloc(payload));
      remaining -= segmentSize;
    }
    const bytes = Buffer.concat([original.subarray(0, 2), ...segments, original.subarray(2)]);
    expect(bytes.length).toBe(5 * 1024 * 1024);
    expect(proofModule.proofFileType(bytes)).toBe('image/jpeg');
    const meta = { id, action: 'prepare', sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length, contentType: 'image/jpeg' };
    const prepared = res();
    await proof({ method: 'POST', headers: { cookie: 'hrs_banking_session=test-session' }, body: meta }, prepared);
    expect(prepared.statusCode).toBe(200);
    mocks.download.mockResolvedValue(bytes);
    mocks.attachProof.mockImplementation(async (_id, value) => { row.proof_path = value.path; return row; });
    const finalized = res();
    await proof({ method: 'POST', headers: { cookie: 'hrs_banking_session=test-session' },
      body: { ...meta, action: 'finalize' } }, finalized);
    expect(finalized.statusCode).toBe(200);
    expect(finalized.body.proofReceived).toBe(true);
  });
});
