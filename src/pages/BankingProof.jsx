import { useEffect, useMemo, useState } from 'react';

const MAX_PROOF = 5 * 1024 * 1024;
const API = '/api/send-email?operation=followup-proof';
const TYPES = ['application/pdf', 'image/jpeg', 'image/png'];
async function api(id, action, extra = {}) {
  const response = await fetch(API, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, action, ...extra }) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Request failed');
  return result;
}
async function fileHash(file) {
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export default function BankingProof() {
  const id = useMemo(() => new URLSearchParams(window.location.search).get('id'), []);
  const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || '');
  const [code, setCode] = useState('');
  const [ready, setReady] = useState(false);
  const [received, setReceived] = useState(false);
  const [status, setStatus] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!validId) return;
    fetch(`${API}&id=${encodeURIComponent(id)}`, { credentials: 'same-origin', cache: 'no-store' })
      .then(async response => {
        if (response.status === 401) return;
        if (!response.ok) throw new Error('This invitation is unavailable.');
        const result = await response.json();
        setReady(true); setReceived(result.proofReceived); setStatus(result.signingStatus);
      }).catch(e => setError(e.message));
  }, [id, validId]);

  async function start(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try {
      const result = await api(id, 'start', { code });
      setReady(true); setReceived(result.proofReceived); setStatus(result.signingStatus);
      setCode('');
    } catch { setError('The code is invalid or has already been used. Ask your broker for a new invitation if needed.'); }
    finally { setBusy(false); }
  }

  async function sign() {
    const result = await api(id, 'continue');
    if (!result.signingUrl) throw new Error('The signing request is unavailable.');
    window.location.assign(result.signingUrl);
  }

  async function upload() {
    if (busy || !file) return;
    setBusy(true); setFailed(false); setError('');
    try {
      if (!TYPES.includes(file.type) || file.size < 100 || file.size > MAX_PROOF) {
        throw new Error('Choose a PDF, JPG or PNG up to 5 MiB.');
      }
      const metadata = { sha256: await fileHash(file), size: file.size, contentType: file.type };
      const prepared = await api(id, 'prepare', metadata);
      if (!prepared.proofReceived) {
        const response = await fetch(prepared.uploadUrl, { method: 'PUT', body: file,
          headers: { 'Content-Type': file.type }, cache: 'no-store' });
        try { await api(id, 'finalize', metadata); }
        catch { throw new Error(response.ok ? 'The stored file could not be verified.' : 'The upload failed.'); }
      }
      setReceived(true);
      await sign();
    } catch (e) { setFailed(true); setError(`${e.message} Retry or continue without proof.`); }
    finally { setBusy(false); }
  }

  async function skip() {
    if (busy) return;
    setBusy(true); setError('');
    try { await sign(); }
    catch { setError('The signing request is unavailable. Please retry or contact your broker.'); }
    finally { setBusy(false); }
  }

  return <main className="min-h-screen bg-background flex items-center justify-center p-5">
    <div className="max-w-lg w-full bg-white border rounded-xl p-6 space-y-4">
      <h1 className="font-heading text-xl text-hrs-blue">Banking confirmation</h1>
      {!validId ? <p role="alert" className="text-red-700 text-sm">This invitation is invalid. Contact your broker.</p> : !ready ?
        <form onSubmit={start} className="space-y-3">
          <p className="text-sm">Enter the one-time code from your HRS invitation to continue. No account is needed.</p>
          <label className="block text-sm">Invitation code
            <input className="block mt-1 w-full border rounded px-3 py-2" autoComplete="one-time-code"
              value={code} onChange={event => setCode(event.target.value)} maxLength={16} />
          </label>
          <button type="submit" disabled={busy || code.trim().length !== 16}
            className="px-4 py-2 rounded bg-hrs-blue text-white text-sm disabled:opacity-50">Continue</button>
        </form> : <>
          {received ? <p className="text-sm font-semibold text-green-700">Proof received · Awaiting signature</p> :
            <p className="text-sm">You may upload bank proof before signing. This step is optional.</p>}
          {status === 'pending' ? <div className="space-y-3">
            {!received && <label className="block text-sm">Proof PDF, JPG or PNG · maximum 5 MiB
              <input className="block mt-1 w-full" type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
                onChange={event => setFile(event.target.files?.[0] || null)} />
            </label>}
            {!received && <button type="button" disabled={!file || busy} onClick={upload}
              className="px-4 py-2 rounded bg-hrs-blue text-white text-sm disabled:opacity-50">
              {busy ? 'Working…' : failed ? 'Retry upload' : 'Upload and continue'}
            </button>}
            <button type="button" disabled={busy} onClick={skip} className="block text-sm underline">
              {received ? 'Continue to signing' : 'Continue without proof'}
            </button>
          </div> : <p className="text-sm">This signing request is {status || 'unavailable'}. Contact your broker if you need help.</p>}
        </>}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </div>
  </main>;
}
