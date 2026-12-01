-- GRID//NODE: drop a dead RLS policy (Ponytail audit smaller finding S4,
-- 2026-12-01).
--
-- webauthn_credentials_owner_update can never fire: migration
-- 20260907120000_cloud_record_integrity revoked ALL privileges on
-- webauthn_credentials from authenticated and re-granted SELECT only
-- ("passkey mutation is restricted to server code and the owner-scoped
-- revocation RPC, never direct credential updates"). An UPDATE policy
-- for a role holding no UPDATE grant is inert; keeping it invites a
-- future editor to assume direct updates are possible. The policy is
-- also removed from supabase/webauthn-schema.sql so fresh provisioning
-- does not recreate it. The historical 20260802 migration is untouched.

drop policy if exists webauthn_credentials_owner_update on public.webauthn_credentials;
