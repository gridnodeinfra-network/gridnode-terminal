-- GRID//NODE usage events: stop trusting a client-supplied user_id
-- (Ponytail audit finding 6, 2026-12-01).
--
-- Before this migration the anon insert policy was `with check (true)`,
-- so anyone holding the public anon key could insert rows naming ANY
-- user_id. Identified events now go through track_usage_event(), which
-- derives the user id from the caller's JWT (auth.uid()) and ignores
-- client-supplied identity entirely. Anonymous inserts remain possible
-- but only with user_id NULL.
--
-- SHIP ORDER: apply this migration in production BEFORE or WITH the
-- client release whose tracker calls the RPC. The client falls back to
-- the legacy direct insert when the RPC is missing, so applying the
-- migration first is safe for older clients still in the field; their
-- identified inserts are rejected by the tightened policy below and
-- only their anonymous events land, which is the intended end state.

create or replace function public.track_usage_event(
  p_session_id text,
  p_event text,
  p_path text default null,
  p_host text default null,
  p_lang text default null,
  p_referrer_host text default null,
  p_app_version text default null,
  p_auth_method text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := (select auth.uid());
begin
  if v_user_id is null then
    raise exception 'track_usage_event requires an authenticated caller';
  end if;
  -- The table's own check constraints bound every text field, exactly as
  -- they do for direct inserts.
  insert into public.usage_events
    (session_id, user_id, event, path, host, lang, referrer_host, app_version, auth_method)
  values
    (p_session_id, v_user_id, p_event, p_path, p_host, p_lang, p_referrer_host, p_app_version, p_auth_method);
end;
$$;

-- PostgREST binds RPC arguments by name; the client sends the p_* keys.
-- Postgres grants EXECUTE to PUBLIC on new functions by default, so the
-- revoke must target PUBLIC (house pattern, see 20260915 hardening).
revoke execute on function public.track_usage_event(text, text, text, text, text, text, text, text) from public, anon;
grant execute on function public.track_usage_event(text, text, text, text, text, text, text, text) to authenticated;

-- Anonymous rows may no longer claim an identity.
drop policy if exists usage_events_anon_insert on public.usage_events;
create policy usage_events_anon_insert on public.usage_events
  for insert to anon with check (user_id is null);
