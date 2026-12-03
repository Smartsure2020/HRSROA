import { signedReadUrl, updateFollowup, verifiedFollowupBytes } from './followupRepo.js';

const evidence = [
  ['source', 'source_path', 'source_sha256'],
  ['signed', 'signed_path', 'signed_sha256'],
  ['certificate', 'certificate_path', 'certificate_sha256'],
  ['audit', 'audit_path', 'audit_sha256'],
  ['proof', 'proof_path', 'proof_sha256'],
];

export async function syncFollowupToCrm(row) {
  const baseUrl = process.env.CRM_BASE_URL;
  const secret = process.env.CRM_INTEGRATION_SECRET;
  if (!baseUrl || !secret || secret.length < 32) throw new Error('crm_not_configured');
  const url = new URL('/api/integrations/roa-followup-sync', baseUrl);
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') throw new Error('crm_base_url_insecure');
  const files = {};
  for (const [key, pathKey, hashKey] of evidence) {
    if (!row[pathKey]) continue;
    const bytes = await verifiedFollowupBytes(row[pathKey], row[hashKey]);
    const max = key === 'proof' ? 5 * 1024 * 1024 : key === 'source' ? 12 * 1024 * 1024 : 25 * 1024 * 1024;
    if (bytes.length > max) throw new Error('evidence_too_large');
    files[key] = {
      signedUrl: await signedReadUrl(row[pathKey], 300), size: bytes.length, sha256: row[hashKey],
      contentType: key === 'proof' ? row.proof_content_type : 'application/pdf',
    };
  }
  const payload = {
    requestId: row.id, submissionId: row.submission_id, adviserEmail: row.advisor_email,
    kind: row.kind, status: row.status, signerName: row.signer_name,
    signerEmail: row.signer_email, sentAt: row.sent_at, completedAt: row.completed_at,
    evidence: files,
  };
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` };
  if (process.env.CRM_VERCEL_AUTOMATION_BYPASS_SECRET) {
    headers['x-vercel-protection-bypass'] = process.env.CRM_VERCEL_AUTOMATION_BYPASS_SECRET;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(url, { method: 'POST', headers,
      body: JSON.stringify(payload), signal: controller.signal });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.requestId !== row.id) throw new Error(result.error || 'crm_sync_failed');
    return updateFollowup(row.id, { crm_sync_status: 'linked', crm_sync_error: null,
      crm_synced_at: new Date().toISOString() });
  } catch (error) {
    const code = /^[a-z0-9_]{1,64}$/.test(error?.message || '') ? error.message : 'crm_sync_failed';
    await updateFollowup(row.id, { crm_sync_status: 'failed', crm_sync_error: code });
    throw error;
  } finally { clearTimeout(timer); }
}

export async function maybeSyncFollowupToCrm(row) {
  if (!['pending', 'completed', 'declined'].includes(row.status)) return row;
  try { return await syncFollowupToCrm(row); }
  catch (error) {
    const code = /^[a-z0-9_]{1,64}$/.test(error?.message || '') ? error.message : 'sync_failed';
    console.warn('Follow-up CRM sync deferred:', code);
    return row;
  }
}
