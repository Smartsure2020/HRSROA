# ROA follow-up signing: staging handoff

## Candidate revisions

- HRSROA code commit: `1923d3612d5edd93e787856599dd71e6107456ba` (includes the staging-discovered PDF runtime packaging fix).
- hrs-crm code commit: `17ec2a0ee92c0e311142bf479bc3a73e8f8b1baf`.
- Both draft PRs now target `main`. Amendment PR #10 was already merged; a fresh remote ancestry check confirmed that `feat/roa-amend-roa` is included in `main` before retargeting HRS PR #12. Its feature-only diff is 41 files, including the staging packaging fix in `vercel.json`.

## Staging progress — 2026-12-07

- CRM migration 028 was applied by the operator and verified: follow-up table and immutability trigger present, RLS enabled, browser SELECT denied, service-role INSERT allowed. CRM Preview `dpl_6czB2W3NSHa7XivjsquKoZar7Cjv` is READY at `17ec2a0`.
- Both HRS follow-up migrations applied successfully in `HRS ROA Staging` (`rylfshngbafldisqrhec`). All seven invitation/session columns and the service-only access boundary were verified.
- Required branch configuration entries are present. Both deployed broker endpoints return 401 without app authentication. The initial HRS banking-proof API failed at import with `DOMMatrix is not defined`; commit `1923d36` explicitly includes the existing PDF.js canvas dependencies and worker in the two affected Vercel function bundles. Preview `dpl_E4W7vhiNE5u7GonrRHgvMAyS93Js` is READY at that commit. Deployed rechecks passed: nonexistent proof request gives 404, wrong-method schedule creation gives 405, unauthenticated broker follow-up listing gives 401. Parsing an actual uploaded PDF remains part of the authenticated journey checks.
- The operator approved making only the HRS follow-up Preview hostname public for acceptance: `hrsroa-git-feat-roa-followu-ec98a1-juan-pauls-projects-0bbfd34a.vercel.app`. Its account-free banking page now returns 200. Restore that hostname's Vercel protection when acceptance finishes; production protection was not changed.
- Test broker: `juan-paul@hrsinsurance.co.za` (confirmed existing staging account). Controlled test recipient: `marketing@smartsure2020.co.za`. There is no completed staging ROA for that broker/recipient combination yet. Create a new clearly synthetic ROA; do not change an existing signed revision's signer.
- Browser automation currently cannot start (`failed to write kernel assets`), so authenticated browser journeys remain unexecuted. No client invitation has been sent in this staging run. Both PRs remain draft.

## Client and broker journey

The broker starts from My ROAs or the linked CRM record, chooses an evidenced, completed ROA revision, and confirms the frozen signer. A policy schedule is previewed page by page; the chosen page and signature position are retained with the exact source PDF. A banking request generates a separate Banking Details Confirmation. The original signed ROA and its evidence are never changed.

For banking, Documenso v2 is asked to distribute with `NONE`, which generates the intended recipient's signing URL without sending a provider email. HRS sends one invitation email with a request-scoped, one-time code and a page URL that contains only the request ID. Opening that URL in an email preview does not consume the code. The client explicitly starts a seven-day, HttpOnly session on the public HRS page; no HRS account is needed. The server verifies the request, frozen signer and recipient before disclosing the Documenso signing URL. A request ID or email address alone is insufficient.

The client can upload proof and continue, or continue without proof. A failed upload leaves Retry and Skip available. The server validates the stored bytes, size, type and hash before marking proof received. If the client leaves after upload, both broker views display **Proof received · Awaiting signature** independently of signing status. Refreshing the recipient page resumes through the session cookie. A broker reminder sends a new one-time code to the same HRS page, so the client resumes at the appropriate step. Resend idempotency keys prevent duplicate invitation sends during a 24-hour retry window; an ambiguous send older than 23 hours fails closed for manual review. A request UUID and Documenso external ID bind retries to one envelope.

The banking PDF retains account and branch numbers as text, including leading zeroes. The only monthly collection choices are 1st, 5th, 7th, 15th and 25th. It omits the monthly premium and new debit-order mandate wording.

## Supported sizes and transport

| Path | Supported size | Transport and validation |
| --- | ---: | --- |
| Broker schedule upload | 12 MiB PDF | Broker-scoped API issues a private Supabase signed upload URL. Browser uploads directly. Server re-downloads, parses every page, checks size and hashes before creating a request. |
| Client bank proof upload | 5 MiB PDF, JPG or PNG | One-time-code session issues a request-scoped private signed upload URL. Server re-downloads and verifies size, hash and file format before attaching an immutable proof record. |
| Broker HRS evidence download | Source 12 MiB; proof 5 MiB; signed PDF, certificate and audit log 25 MiB each | Broker-scoped API verifies stored hash, then returns a 120-second private read URL. Browser checks downloaded size and SHA-256. This also covers original ROA PDF downloads. |
| HRS-to-CRM evidence sync | Source 12 MiB; proof 5 MiB; signed PDF, certificate and audit log 25 MiB each | Small authenticated JSON carries five-minute private read URLs, byte sizes and SHA-256. CRM accepts only the configured ROA Storage origin and paths for the exact request or submission, downloads each file with a byte cap, verifies it and files it once. Original signed ROA sync uses the same method. |
| CRM broker follow-up download | 25 MiB per signed evidence file | Broker ownership is checked on every request; the private Blob is hash-verified and returned in 2 MiB chunks, then checked again in the browser. |

Vercel's ordinary function request and response limit is 4.5 MB. Base64 inflates a binary file by about one third: a 5 MiB proof becomes about 6.7 MiB, a 12 MiB schedule about 16 MiB, and a 12 + 5 + 25 + 25 + 25 MiB evidence set could exceed 120 MiB as base64 JSON. Route body-parser limits do not raise the platform limit. The new signed URL paths keep these file bodies off Vercel functions; CRM chunk responses stay below it. Legacy original-ROA base64 requests remain accepted only when small enough for the now 1 MiB integration route.

## Staging sequence and dependencies

1. Apply CRM migration `028_roa_followup_receipts.sql` in staging, then deploy CRM draft PR #15. Its existing integration secret and private Blob token remain in use. Set the non-secret `HRS_ROA_EVIDENCE_ORIGIN` to the exact HTTPS origin of the HRS ROA Supabase Storage project.
2. Apply HRS migrations `20261127092302_roa_followup_signing.sql` and `20261203_roa_followup_pre_signing.sql` in staging, then deploy draft PR #12. The second migration is additive and rerunnable if the first was already applied. Keep `roa-pdfs` private.
3. Confirm that this PR's preview branch has `DOCUMENSO_BASE_URL`, `DOCUMENSO_API_TOKEN`, `HRS_ROA_PUBLIC_URL`, `RESEND_API_KEY_R` or `RESEND_API_KEY`, `CRM_BASE_URL`, and `CRM_INTEGRATION_SECRET`. The local environment cannot read the configured Documenso instance build, and the currently inspected Vercel preview configuration did not expose all of these keys for this branch. No secret or environment setting was changed in this work.
4. Against the configured **staging** Documenso instance, use synthetic recipients and confirm `POST /api/v2/envelope/distribute` with `distributionMethod: NONE` sends no provider invitation, returns exactly the intended recipient's `signingUrl`, and that its GET envelope response permits safe retry after a timeout. The published Documenso API documents this mechanism; the configured instance remains an explicit staging dependency.
5. Complete the deployed acceptance checks below before a real client request. No deployment, production migration, secret change or real invitation is part of this candidate.

## Verification record

Local or mocked checks:

- Two-page synthetic insurer schedule: page two and frozen signer retained; a readable PDF at exactly 12 MiB accepted and 12 MiB + 1 byte rejected.
- Synthetic phone-photo JPEG: stored proof verified at exactly 5 MiB; 5 MiB + 1 byte rejected. Pre-sign PDF proof, recipient session, invitation preview and interruption status are covered by local route tests. The no-proof and failed-upload button paths were checked in source and still need deployed browser exercise.
- One-time code and session boundary: a preview GET leaves the code unused; wrong or replayed code does not grant access; a mismatched Documenso recipient cannot receive the signing link.
- CRM follow-up and original signed-ROA evidence sets above the old 4.5 MB request limit file successfully in mocked storage. Identical retries are adopted; different hashes conflict.
- HRS migration applies twice in local Postgres without granting recipient/browser table access.
- Before staging, HRS full tests: 709 passed. At packaging commit `1923d36`, the full suite had 708 passes and one 30-second migration-test timeout while lint/build ran concurrently; that test passed in isolation in 15 seconds. ESLint and production build passed at that commit. The earlier HRS typecheck comparison found 223 diagnostics on both this branch and the amendment base with the same per-file counts.
- CRM full tests: 459 passed and two XLSX dependency-pin checks failed. ESLint, typecheck and production build passed. The two XLSX failures reproduce on `main` with the same installed `xlsx` 0.18.5 versus lockfile 0.20.3 mismatch.

Deployed staging checks still required:

- Start from both My ROAs and the linked CRM record. Verify the selected revision, resolved signer, and signature box on the actual insurer schedule page.
- Confirm exactly one email invitation, no provider email for banking, recipient-specific signing URL, email-preview safety, refresh and timeout retry without another envelope or proof record, and reminders to the correct step.
- Exercise banking with proof, without proof, after upload failure and after interruption between successful upload and signing. Confirm proof and signing statuses independently in HRS and CRM.
- Test a representative insurer schedule, a real phone photo, files at and above both upload limits, and a complete signed PDF/certificate/audit/proof set above 4.5 MB.
- Confirm recipient and broker boundaries, CRM outage recovery and partial transfer reconciliation, and preservation of the original signed ROA and its evidence.

Provider and transport references: [Documenso distribution and recipient URLs](https://docs.documenso.com/docs/developers/api/documents), [Documenso no-email distribution](https://docs.documenso.com/docs/users/documents/send), [Supabase signed uploads](https://supabase.com/docs/guides/storage/uploads/standard-uploads), [Vercel function limits](https://vercel.com/docs/functions/limitations).
