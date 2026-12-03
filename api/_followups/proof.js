import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { getDocumensoEnvelope } from '../_lib/documensoClient.js';
import { getServerSupabase } from '../_lib/supabaseServer.js';
import { attachProof, findFollowup, followupPath, hashAccessToken, isRequestId, signedUploadUrl } from '../_lib/followupRepo.js';
import { downloadPdf } from '../_lib/submissionRepo.js';
import { sha256HexOfBytes } from '../_lib/sha256.js';
import { maybeSyncFollowupToCrm } from '../_lib/followupCrm.js';
import { verifiedSigningUrl } from '../_lib/followupInvitation.js';

const MAX_PROOF = 5 * 1024 * 1024;
const TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
const COOKIE = 'hrs_banking_session';
const sameHash = (value, expected) => {
  const a = Buffer.from(hashAccessToken(value || ''), 'hex'), b = Buffer.from(expected || '', 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};
const cookie = req => String(req.headers?.cookie || '').split(';').map(s => s.trim())
  .find(s => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || '';
const sessionValid = (req, row) => Boolean(row.proof_session_expires_at
  && Date.parse(row.proof_session_expires_at) > Date.now()
  && sameHash(cookie(req), row.proof_session_hash));
const pathFor = (id, hash, type) => followupPath(id, `proof-${hash}.${TYPES[type]}`);

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function validPng(bytes) {
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10]))) return false;
  let offset = 8, image = false, pixels = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) return false;
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const end = offset + 12 + length;
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false;
    if (!image) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = bytes.readUInt32BE(offset + 8), height = bytes.readUInt32BE(offset + 12);
      if (!width || !height || width > 10000 || height > 10000) return false;
      image = true;
    }
    if (type === 'IDAT') pixels = true;
    if (type === 'IEND') return pixels && length === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}
function validJpeg(bytes) {
  if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[bytes.length - 2] !== 255 || bytes[bytes.length - 1] !== 217) return false;
  let offset = 2, dimensions = false;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 255) return false;
    const marker = bytes[offset + 1];
    if (marker === 218) return dimensions && bytes.readUInt16BE(offset + 2) >= 6;
    if (marker === 217) return false;
    const size = bytes.readUInt16BE(offset + 2);
    if (size < 2 || offset + 2 + size > bytes.length) return false;
    if ([192, 193, 194, 195].includes(marker)) {
      if (size < 8) return false;
      const height = bytes.readUInt16BE(offset + 5), width = bytes.readUInt16BE(offset + 7);
      if (!width || !height || width > 10000 || height > 10000) return false;
      dimensions = true;
    }
    offset += 2 + size;
  }
  return false;
}
export function proofFileType(bytes) {
  if (bytes.subarray(0, 5).toString() === '%PDF-' && bytes.includes(Buffer.from('%%EOF'))) return 'application/pdf';
  if (bytes.length > 4 && validJpeg(bytes)) return 'image/jpeg';
  if (bytes.length > 28 && validPng(bytes)) return 'image/png';
  return null;
}

async function signingLink(row) {
  if (row.status !== 'pending' || !row.envelope_id) throw new Error('signing_unavailable');
  const envelope = await getDocumensoEnvelope(row.envelope_id);
  if (envelope?.externalId !== row.id || String(envelope.status).toUpperCase() !== 'PENDING') throw new Error('signing_unavailable');
  const recipients = (envelope.recipients || []).filter(item => item.email?.toLowerCase() === row.signer_email.toLowerCase()
    && String(item.role).toUpperCase() === 'SIGNER');
  if (recipients.length !== 1 || !recipients[0].id
    || String(recipients[0].signingStatus).toUpperCase() === 'SIGNED') throw new Error('signing_unavailable');
  const link = verifiedSigningUrl(row.signing_url) || verifiedSigningUrl(recipients[0].signingUrl);
  if (!link) throw new Error('signing_unavailable');
  return link;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'method_not_allowed' });
  const id = req.method === 'GET' ? req.query?.id : req.body?.id;
  if (!isRequestId(id)) return res.status(400).json({ error: 'invalid_request_id' });
  const row = await findFollowup(id);
  if (!row || row.kind !== 'banking') return res.status(404).json({ error: 'not_found' });
  const action = req.body?.action;
  if (req.method === 'POST' && action === 'start') {
    const code = String(req.body?.code || '').trim().toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(code) || !sameHash(code, row.proof_access_hash)
      || row.invite_consumed_at || !row.invitation_sent_at) return res.status(404).json({ error: 'invitation_unavailable' });
    const token = randomBytes(32).toString('base64url');
    const { data, error } = await getServerSupabase().from('roa_followup_requests')
      .update({ invite_consumed_at: new Date().toISOString(), proof_session_hash: hashAccessToken(token),
        proof_session_expires_at: new Date(Date.now() + 7 * 86400_000).toISOString() })
      .eq('id', id).eq('proof_access_hash', row.proof_access_hash).is('invite_consumed_at', null)
      .select('id').maybeSingle();
    if (error || !data) return res.status(409).json({ error: 'invitation_already_used' });
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/api/send-email; Max-Age=604800${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
    return res.status(200).json({ proofReceived: Boolean(row.proof_path), signingStatus: row.status });
  }
  if (!sessionValid(req, row)) return res.status(401).json({ error: 'session_required' });
  if (req.method === 'GET') return res.status(200).json({ proofReceived: Boolean(row.proof_path), signingStatus: row.status });
  if (action === 'continue') {
    try { return res.status(200).json({ signingUrl: await signingLink(row) }); }
    catch { return res.status(409).json({ error: 'signing_unavailable' }); }
  }
  const { sha256, size, contentType } = req.body || {};
  if (!['prepare', 'finalize'].includes(action)) return res.status(400).json({ error: 'invalid_action' });
  if (!/^[0-9a-f]{64}$/.test(sha256 || '') || !TYPES[contentType]
    || !Number.isInteger(size) || size < 100 || size > MAX_PROOF) return res.status(400).json({ error: 'invalid_file' });
  if (row.proof_path) return res.status(200).json({ proofReceived: true, repeated: true });
  const path = pathFor(id, sha256, contentType);
  if (action === 'prepare') {
    try { return res.status(200).json({ uploadUrl: await signedUploadUrl(path) }); }
    catch { return res.status(502).json({ error: 'upload_unavailable' }); }
  }
  try {
    const bytes = await downloadPdf(path);
    if (bytes.length !== size || bytes.length > MAX_PROOF || sha256HexOfBytes(bytes) !== sha256
      || proofFileType(bytes) !== contentType) return res.status(422).json({ error: 'stored_file_invalid' });
    if (contentType === 'application/pdf') {
      const pdf = await getDocument({ data: new Uint8Array(bytes) }).promise;
      await pdf.destroy();
    }
    const updated = await attachProof(id, { path, hash: sha256, contentType });
    await maybeSyncFollowupToCrm(updated);
    return res.status(200).json({ proofReceived: true });
  } catch { return res.status(502).json({ error: 'proof_upload_failed' }); }
}
