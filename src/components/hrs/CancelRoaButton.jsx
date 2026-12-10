import { useId, useState } from 'react';
import { Ban } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { toast } from '@/components/ui/use-toast';
import { cancelRoa } from '../../lib/roaSubmissionClient';
import { CANCELLATION_REASONS, cancellationErrorMessage, canCancelRoa } from '../../lib/roaCancellation';

export default function CancelRoaButton({ submission, onSubmissionUpdate, disabled = false }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('policy_not_accepted');
  const [error, setError] = useState('');
  const reasonId = useId();
  if (!canCancelRoa(submission)) return null;

  async function confirm() {
    setBusy(true);
    setError('');
    try {
      const result = await cancelRoa(submission.submissionId, reason);
      setOpen(false);
      onSubmissionUpdate?.(result.submission);
      toast({ title: 'ROA cancelled', description: 'The request is closed and no further signing reminders will be sent. The ROA history has been kept.' });
    } catch (err) {
      const message = cancellationErrorMessage(err?.code || err?.message);
      setError(message);
      if (err?.data?.submission) {
        onSubmissionUpdate?.(err.data.submission);
        if (!canCancelRoa(err.data.submission)) {
          toast({ title: 'ROA status changed', description: message, variant: 'destructive' });
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) { setOpen(next); setError(''); } }}>
      <button type="button" disabled={disabled || busy} onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-red-200 text-red-700 text-[0.75rem] font-semibold hover:bg-red-50 disabled:opacity-40">
        <Ban className="w-3.5 h-3.5" /> Cancel ROA
      </button>
      <DialogContent>
        <DialogTitle>Cancel this ROA?</DialogTitle>
        <DialogDescription>
          This closes the signing request and stops future signature reminders. The client will no longer be able to sign it.
          The ROA and its history will be kept. This does not cancel an insurance policy.
        </DialogDescription>
        <p className="text-sm font-semibold">{submission.clientReference || submission.submissionId}</p>
        <label htmlFor={reasonId} className="text-sm font-medium">Reason for cancellation</label>
        <select id={reasonId} value={reason} disabled={busy} onChange={(event) => setReason(event.target.value)}
          className="w-full rounded-md border p-2 text-sm bg-background">
          {Object.entries(CANCELLATION_REASONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" disabled={busy} onClick={() => setOpen(false)} className="rounded-md border px-4 py-2 text-sm">Keep ROA</button>
          <button type="button" disabled={busy} onClick={confirm} className="rounded-md bg-red-700 text-white px-4 py-2 text-sm disabled:opacity-50">
            {busy ? 'Cancelling...' : 'Confirm cancellation'}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
