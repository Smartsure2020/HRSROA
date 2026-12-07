// GET /api/roa-submissions/pdf?id=ROA-<uuid>&kind=canonical|signed|certificate|audit-log
//
// Downloads one of the stored evidence artefacts for the submission. Broker-
// scoped (404 for non-owner, same as get.js). Never streams from a browser-
// supplied path — the storage path is chosen by the server based on the
// requested `kind`.
//
// Contract:
//   • canonical    → StoragePaths.canonical(id); must always exist for any
//                    non-terminal submission.
//   • signed       → StoragePaths.signed(id); only exists after DocuSign
//                    completion; 409 if not yet available.
//   • certificate  → StoragePaths.certificate(id); same 409 semantics.

import { requireAuthenticatedBroker } from '../_lib/auth.js';
import { downloadPdf, loadSubmissionForBroker, signedSubmissionUrl, StoragePaths } from '../_lib/submissionRepo.js';
import { sha256HexOfBytes } from '../_lib/sha256.js';
import { isSubmissionId } from '../../src/lib/roaSubmissionSnapshot.js';
import { buildDerivedCompliancePdf, DERIVED_COMPLIANCE_KINDS } from '../_lib/derivedCompliancePdf.js';

const KINDS = ['canonical', 'signed', 'certificate', 'audit-log', ...DERIVED_COMPLIANCE_KINDS];

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const user = await requireAuthenticatedBroker(req, res);
  if (!user) return;

  const id = String(req.query?.id ?? '');
  const kind = String(req.query?.kind ?? 'canonical');
  if (!isSubmissionId(id)) return res.status(400).json({ error: 'Invalid submissionId' });
  if (!KINDS.includes(kind)) return res.status(400).json({ error: 'Invalid kind' });

  const row = await loadSubmissionForBroker(id, user);
  if (!row) return res.status(404).json({ error: 'not_found' });

  if (DERIVED_COMPLIANCE_KINDS.includes(kind)) {
    try {
      const derived = buildDerivedCompliancePdf(row, kind);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', String(derived.bytes.length));
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(derived.filename)}`);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).send(derived.bytes);
    } catch (err) {
      if (['broker_appointment_not_available', 'letter_investigation_not_available'].includes(err?.code)) {
        return res.status(409).json({ error: err.code });
      }
      console.error('roa-submissions/pdf: derived compliance generation failed', err?.message);
      return res.status(500).json({ error: 'derived_compliance_generation_failed' });
    }
  }

  let storagePath;
  let expectedHash = null;
  if (kind === 'canonical') {
    storagePath = row.pdf_storage_path || StoragePaths.canonical(id);
    expectedHash = row.pdf_sha256;
  } else if (kind === 'signed') {
    storagePath = row.signed_pdf_storage_path;
    expectedHash = row.signed_pdf_sha256;
    if (!storagePath) return res.status(409).json({ error: 'signed_not_available' });
  } else if (kind === 'certificate') {
    storagePath = row.certificate_storage_path;
    expectedHash = row.certificate_sha256;
    if (!storagePath) return res.status(409).json({ error: 'certificate_not_available' });
  } else {
    storagePath = row.audit_log_storage_path;
    expectedHash = row.audit_log_sha256;
    if (!storagePath) return res.status(409).json({ error: 'audit_log_not_available' });
  }

  let bytes;
  try {
    bytes = await downloadPdf(storagePath);
  } catch (err) {
    console.error('roa-submissions/pdf: download failed', err?.message);
    return res.status(500).json({ error: 'storage_download_failed' });
  }

  // Defence-in-depth: verify the stored bytes still match the recorded hash
  // before serving them. Prevents a silently corrupted / replaced object
  // from being served as authoritative.
  if (expectedHash) {
    const actual = sha256HexOfBytes(bytes);
    if (actual !== expectedHash) {
      console.error(`roa-submissions/pdf: hash mismatch for ${id}/${kind}`);
      return res.status(500).json({ error: 'evidence_hash_mismatch' });
    }
  }

  const filename = `${id}-${kind}.pdf`;
  if (req.query?.ticket === '1') {
    let signedUrl;
    try { signedUrl = await signedSubmissionUrl(storagePath); }
    catch { return res.status(502).json({ error: 'download_unavailable' }); }
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json({ url: signedUrl, size: bytes.length,
      sha256: expectedHash || sha256HexOfBytes(bytes), filename });
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', String(bytes.length));
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.status(200).send(bytes);
}
