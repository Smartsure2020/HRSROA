-- Additive upgrade for banking proof before signing. Works whether the original
-- follow-up migration was already applied in staging or is applied just now.
alter table public.roa_followup_requests
  add column if not exists proof_session_hash text,
  add column if not exists proof_session_expires_at timestamptz,
  add column if not exists invite_consumed_at timestamptz,
  add column if not exists invitation_attempted_at timestamptz,
  add column if not exists invitation_sent_at timestamptz,
  add column if not exists invitation_version integer not null default 0,
  add column if not exists signing_url text;

-- The existing table remains service-role only. A request id and signer email
-- have no direct database or Storage access.
