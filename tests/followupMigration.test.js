import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';

const migration = name => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');

describe('banking pre-signing migration', () => {
  it('upgrades an already-created follow-up table twice without giving browser roles access', async () => {
    const db = new PGlite();
    try {
      await db.exec(`create role anon nologin; create role authenticated nologin;
        create role service_role nologin; create table public.roa_submissions (id text primary key);`);
      await db.exec(migration('20261127092302_roa_followup_signing.sql'));
      const upgrade = migration('20261203_roa_followup_pre_signing.sql');
      await db.exec(upgrade);
      await db.exec(upgrade);
      const columns = await db.query(`select column_name from information_schema.columns
        where table_name = 'roa_followup_requests'`);
      expect(columns.rows.map(row => row.column_name)).toEqual(expect.arrayContaining([
        'proof_session_hash', 'proof_session_expires_at', 'invite_consumed_at',
        'invitation_attempted_at', 'invitation_sent_at', 'invitation_version', 'signing_url',
      ]));
      const access = await db.query(`select has_table_privilege('anon','public.roa_followup_requests','SELECT') as anon,
        has_table_privilege('authenticated','public.roa_followup_requests','INSERT') as authenticated`);
      expect(access.rows[0]).toMatchObject({ anon: false, authenticated: false });
    } finally { await db.close(); }
  }, 30_000);
});
