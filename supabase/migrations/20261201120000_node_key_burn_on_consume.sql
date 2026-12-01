-- GRID//NODE NODE KEY: burn the use at consumption, not at validation
-- (Ponytail audit finding 3, 2026-12-01).
--
-- STATUS: prepared in the repo only. NOT applied to the live project;
-- applying it is Pipe's separate call, together with the matching
-- redeem-node-key deploy.
--
-- Problem: node_key_validate_grant incremented node_keys.uses at validate
-- time, and the grant that proved it lived only in the browser's local
-- storage. An invitee who validated and then cleared storage, switched
-- devices, or lost the browser profile before finishing signup held no
-- grant, and the key read USED_UP forever with no account and no
-- redemption row.
--
-- Change: both functions keep their exact signatures, so the edge
-- function's RPC surface is unchanged.
--
-- * validate now RESERVES instead of burning: it inserts the grant row
--   without touching uses. A reservation holds capacity for 30 minutes:
--   validate refuses (USED_UP) when uses + live reservations reaches
--   max_uses, where a live reservation is an unconsumed grant for the
--   key created inside the window. After 30 minutes an abandoned
--   reservation releases the key, so the invitee can simply validate
--   again. The grant TOKEN still lives 7 days (edge function), and
--   consumption does not depend on the reservation still being live.
-- * consume now performs the authoritative check inside its own
--   transaction: it locks the key row, re-checks uses < max_uses, and
--   only then burns the use, marks the grant consumed, and records the
--   redemption. Two live grants racing for the last use of a key
--   serialize on the key row; the loser gets USED_UP. Single-use
--   semantics are therefore enforced at the only moment that creates an
--   account, exactly as before.

create or replace function public.node_key_validate_grant(p_code_hash text, p_jti text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r node_keys%rowtype;
  v_reserved integer;
begin
  select * into r from node_keys where code_hash = p_code_hash for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'INVALID');
  end if;
  if r.revoked then
    return jsonb_build_object('ok', false, 'reason', 'REVOKED');
  end if;
  if r.expires_at is not null and r.expires_at < now() then
    return jsonb_build_object('ok', false, 'reason', 'EXPIRED');
  end if;
  -- Capacity = burned uses + live reservations. The key row lock taken
  -- above serializes concurrent validates, so this count cannot race.
  select count(*) into v_reserved
    from node_key_grants
   where code_hash = p_code_hash
     and consumed_at is null
     and created_at > now() - interval '30 minutes';
  if r.uses + v_reserved >= r.max_uses then
    return jsonb_build_object('ok', false, 'reason', 'USED_UP');
  end if;
  insert into node_key_grants (jti, code_hash) values (p_jti, p_code_hash);
  return jsonb_build_object('ok', true, 'reason', 'OK');
end;
$$;

create or replace function public.node_key_consume_grant(p_jti text, p_user_id uuid, p_code_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code_hash text;
  v_consumed_by uuid;
  r node_keys%rowtype;
begin
  select code_hash, consumed_by into v_code_hash, v_consumed_by
    from node_key_grants where jti = p_jti for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'BAD_GRANT');
  end if;
  if v_code_hash != p_code_hash then
    return jsonb_build_object('ok', false, 'reason', 'GRANT_MISMATCH');
  end if;
  if v_consumed_by is not null then
    if v_consumed_by = p_user_id then
      return jsonb_build_object('ok', true, 'reason', 'OK', 'replay', true);
    end if;
    return jsonb_build_object('ok', false, 'reason', 'GRANT_USED');
  end if;
  -- Burn here, not at validate: lock the key row and re-check the limit
  -- inside this transaction before counting the use.
  select * into r from node_keys where code_hash = p_code_hash for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'INVALID');
  end if;
  if r.uses >= r.max_uses then
    return jsonb_build_object('ok', false, 'reason', 'USED_UP');
  end if;
  update node_keys set uses = uses + 1 where code_hash = p_code_hash;
  update node_key_grants
     set consumed_at = now(), consumed_by = p_user_id
   where jti = p_jti;
  insert into node_key_redemptions (code_hash, user_id)
  values (p_code_hash, p_user_id)
  on conflict (user_id) do nothing;
  return jsonb_build_object('ok', true, 'reason', 'OK', 'replay', false);
end;
$$;

-- Permissions are unchanged from the 2026-09-15 hardening (CREATE OR
-- REPLACE preserves them); restated so this file is self-contained.
revoke execute on function public.node_key_validate_grant(text, text) from public;
revoke execute on function public.node_key_consume_grant(text, uuid, text) from public;
grant execute on function public.node_key_validate_grant(text, text) to service_role;
grant execute on function public.node_key_consume_grant(text, uuid, text) to service_role;
