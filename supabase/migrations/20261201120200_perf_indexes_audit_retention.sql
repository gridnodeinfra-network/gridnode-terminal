-- GRID//NODE performance: missing indexes on hot cleanup/FK paths and a
-- retention purge for the WebAuthn audit log (Ponytail audit finding 20,
-- 2026-12-01).
--
-- Indexes:
-- * node_key_redemptions.code_hash / node_key_grants.code_hash /
--   node_key_grants.consumed_by are foreign-key columns with no index;
--   the cascade deletes from auth.users and node_keys scans them.
--   (node_key_redemptions.user_id is already covered by its UNIQUE
--   constraint.)
-- * Both rate-limit functions DELETE by window_start on every call;
--   the tables' primary keys lead with bucket, so those deletes cannot
--   use them. Same for the challenges cleanup by created_at.
-- * webauthn_audit_log already has a created_at index; what it lacked
--   is any retention at all.

create index if not exists node_key_redemptions_code_hash_idx
  on public.node_key_redemptions (code_hash);
create index if not exists node_key_grants_code_hash_idx
  on public.node_key_grants (code_hash);
create index if not exists node_key_grants_consumed_by_idx
  on public.node_key_grants (consumed_by);
create index if not exists node_key_rate_limits_window_idx
  on public.node_key_rate_limits (window_start);
create index if not exists webauthn_rate_limits_window_idx
  on public.webauthn_rate_limits (window_start);
create index if not exists webauthn_challenges_created_idx
  on public.webauthn_challenges (created_at);

-- Retention: delete audit rows older than the retention window (default
-- 90 days) and report how many went. Service-role only, like every other
-- server-side WebAuthn helper. Scheduling is deliberately NOT wired
-- here: run it from the same place other periodic SQL runs (pg_cron if
-- enabled, or a monthly manual run in the SQL editor):
--   select public.purge_webauthn_audit_log();
create or replace function public.purge_webauthn_audit_log(p_retention interval default interval '90 days')
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted integer;
begin
  delete from public.webauthn_audit_log
   where created_at < now() - p_retention;
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke execute on function public.purge_webauthn_audit_log(interval) from public, anon, authenticated;
grant execute on function public.purge_webauthn_audit_log(interval) to service_role;
