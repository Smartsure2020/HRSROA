import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ row: null }));
vi.mock('../api/_lib/followupRepo.js', () => ({
  hashAccessToken: value => createHash('sha256').update(value).digest('hex'),
  updateFollowup: async (_id, patch) => { state.row = { ...state.row, ...patch }; return state.row; },
}));
const { sendBankingInvitation } = await import('../api/_lib/followupInvitation.js');
const id = '11111111-1111-4111-8111-111111111111';
const prior = { ...process.env };

beforeEach(() => {
  state.row = { id, signer_name: 'Synthetic Client', signer_email: 'client@example.test',
    signing_url: 'https://documenso.example/sign/recipient-token', invitation_version: 0 };
  process.env.DOCUMENSO_API_TOKEN = 'x'.repeat(64);
  process.env.DOCUMENSO_BASE_URL = 'https://documenso.example';
  process.env.HRS_ROA_PUBLIC_URL = 'https://roa.example.test';
  process.env.RESEND_API_KEY_R = 'test-key';
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'email_1' }), { status: 200 })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
  Object.assign(process.env, prior);
});

describe('one banking invitation', () => {
  it('sends a code and request page, never the signing URL, with a stable retry key and payload', async () => {
    await sendBankingInvitation(state.row);
    const first = fetch.mock.calls[0][1];
    const body = JSON.parse(first.body);
    expect(body.to).toEqual(['client@example.test']);
    expect(body.text).toContain(`https://roa.example.test/banking-proof?id=${id}`);
    expect(body.text).not.toContain('recipient-token');
    expect(first.headers['Idempotency-Key']).toBe(`hrs-banking-${id}-0`);
    await sendBankingInvitation(state.row);
    const second = fetch.mock.calls[1][1];
    expect(second.body).toBe(first.body);
    expect(second.headers['Idempotency-Key']).toBe(first.headers['Idempotency-Key']);
  });
});
