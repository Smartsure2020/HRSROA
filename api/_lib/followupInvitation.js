import { createHmac } from 'node:crypto';
import { hashAccessToken, updateFollowup } from './followupRepo.js';

export function invitationCode(row) {
  const secret = process.env.DOCUMENSO_API_TOKEN;
  if (!secret || secret.length < 32) throw new Error('invitation_secret_unavailable');
  return createHmac('sha256', secret)
    .update(`banking-invitation:v1:${row.id}:${row.signer_email.toLowerCase()}:${row.invitation_version || 0}`)
    .digest('hex').slice(0, 16).toUpperCase();
}

export function bankingInvitationUrl(row) {
  const configured = process.env.HRS_ROA_PUBLIC_URL;
  if (!configured) throw new Error('public_url_not_configured');
  const url = new URL('/banking-proof', configured);
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') throw new Error('public_url_insecure');
  url.searchParams.set('id', row.id);
  return url.toString();
}

export function verifiedSigningUrl(value) {
  const configured = process.env.DOCUMENSO_BASE_URL;
  if (!configured || !value) return null;
  const url = new URL(value);
  const origin = new URL(configured).origin;
  return url.protocol === 'https:' && url.origin === origin && /\/sign\//.test(url.pathname)
    ? url.toString() : null;
}

export async function sendBankingInvitation(row, { reminder = false } = {}) {
  const apiKey = process.env.RESEND_API_KEY_R || process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('invitation_email_not_configured');
  if (!row.signing_url || !verifiedSigningUrl(row.signing_url)) throw new Error('signing_link_unavailable');
  const code = invitationCode(row);
  const link = bankingInvitationUrl(row);
  if (!row.proof_access_hash || row.proof_access_hash !== hashAccessToken(code)) {
    row = await updateFollowup(row.id, { proof_access_hash: hashAccessToken(code) });
  }
  if (!row.invitation_attempted_at) row = await updateFollowup(row.id, { invitation_attempted_at: new Date().toISOString() });
  if (Date.now() - Date.parse(row.invitation_attempted_at) > 23 * 3600_000) {
    throw new Error('invitation_send_ambiguous_manual_review');
  }
  const subject = reminder ? 'Reminder: your banking confirmation — HRS Insurance'
    : 'Complete your banking confirmation — HRS Insurance';
  const body = {
    from: 'HRS Insurance <info@hrsinsurance.co.za>',
    to: [row.signer_email],
    subject,
    text: `Hello ${row.signer_name},\n\nPlease open ${link} to optionally upload proof, then complete and sign your banking details.\n\nYour one-time code is ${code}. It is only for this request. If you already started on this browser, the page will resume automatically.\n\nHRS Insurance`,
  };
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json',
      'Idempotency-Key': `hrs-banking-${row.id}-${row.invitation_version || 0}` },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`invitation_email_http_${response.status}`);
  const result = await response.json();
  if (!result?.id) throw new Error('invitation_email_ambiguous');
  return updateFollowup(row.id, { invitation_sent_at: new Date().toISOString(),
    ...(reminder ? { last_reminder_at: new Date().toISOString() } : {}) });
}
