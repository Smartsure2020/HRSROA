import { describe, expect, it, vi } from 'vitest';
import { jsPDF } from 'jspdf';
import { createHash } from 'node:crypto';

const id = '11111111-1111-4111-8111-111111111111';
const submissionId = `ROA-${id}`;
const state = vi.hoisted(() => ({ bytes: null, inserted: null }));
vi.mock('../api/_lib/auth.js', () => ({ requireAuthenticatedBroker: async () => ({
  normalizedEmail: 'broker@example.test',
}) }));
vi.mock('../api/_lib/submissionRepo.js', () => ({
  loadSubmissionForBroker: async () => ({ status: 'completed' }),
  downloadPdf: async () => state.bytes,
}));
vi.mock('../api/roa-submissions/send-for-signature.js', () => ({
  signerForSubmission: () => ({ signerName: 'Frozen Client', signerEmail: 'frozen@example.test' }),
}));
vi.mock('../api/_lib/signingLifecycle.js', () => ({ hasRequiredSigningEvidence: () => true }));
vi.mock('../api/_lib/followupRepo.js', () => ({
  findFollowup: async () => state.inserted,
  followupPath: (requestId, name) => `followups/${requestId}/${name}`,
  insertFollowup: async row => { state.inserted = row; return row; },
  isRequestId: value => value === id,
  publicFollowup: row => ({ id: row.id, signaturePage: row.signature_page,
    signerName: row.signer_name, signerEmail: row.signer_email }),
  signedUploadUrl: async () => 'https://storage.example/private-upload?token=test',
  storeFollowupPdf: async () => {},
}));
const create = (await import('../api/_followups/create.js')).default;
function res() { return { statusCode: 200, body: null, setHeader() { return this; },
  status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } }; }

describe('schedule transport and placement', () => {
  it('issues a private upload ticket, verifies a multi-page insurer PDF, and freezes page two', async () => {
    state.inserted = null;
    const pdf = new jsPDF();
    pdf.text('Insurer schedule page one', 20, 20);
    pdf.addPage();
    pdf.text('Insurer schedule signature page', 20, 20);
    state.bytes = Buffer.from(pdf.output('arraybuffer'));
    const sha256 = createHash('sha256').update(state.bytes).digest('hex');
    const prepared = res();
    await create({ method: 'POST', body: { id, submissionId, kind: 'schedule', action: 'prepare-upload', sha256 } }, prepared);
    expect(prepared.statusCode).toBe(200);
    expect(prepared.body.uploadUrl).toContain('private-upload');
    const saved = res();
    await create({ method: 'POST', body: { id, submissionId, kind: 'schedule', page: 2, x: 20, y: 30 } }, saved);
    expect(saved.statusCode).toBe(201);
    expect(saved.body.request).toMatchObject({ signaturePage: 2, signerEmail: 'frozen@example.test' });
    const recovered = res();
    await create({ method: 'POST', body: { id, submissionId, kind: 'schedule', action: 'prepare-upload', sha256 } }, recovered);
    expect(recovered.body.repeated).toBe(true);
    expect(recovered.body.request.id).toBe(id);
    const repeated = res();
    await create({ method: 'POST', body: { id, submissionId, kind: 'schedule', page: 2, x: 20, y: 30 } }, repeated);
    expect(repeated.statusCode).toBe(200);
    expect(repeated.body.repeated).toBe(true);
  });

  it('rejects a file above 12 MiB before PDF parsing or request creation', async () => {
    state.inserted = null;
    state.bytes = Buffer.alloc(12 * 1024 * 1024 + 1);
    state.bytes.write('%PDF-');
    const response = res();
    await create({ method: 'POST', body: { id, submissionId, kind: 'schedule', page: 1, x: 20, y: 30 } }, response);
    expect(response.statusCode).toBe(400);
    expect(state.inserted).toBe(null);
  });

  it('accepts a readable schedule at exactly 12 MiB', async () => {
    state.inserted = null;
    const pdf = new jsPDF();
    pdf.text('Insurer schedule', 20, 20);
    const base = Buffer.from(pdf.output('arraybuffer'));
    const marker = base.lastIndexOf(Buffer.from('startxref'));
    expect(marker).toBeGreaterThan(0);
    state.bytes = Buffer.concat([base.subarray(0, marker),
      Buffer.alloc(12 * 1024 * 1024 - base.length, 10), base.subarray(marker)]);
    expect(state.bytes.length).toBe(12 * 1024 * 1024);
    const response = res();
    await create({ method: 'POST', body: { id, submissionId, kind: 'schedule', page: 1, x: 20, y: 30 } }, response);
    expect(response.statusCode).toBe(201);
  }, 30_000);
});
