-- GRID//NODE NODE KEY: drop the four superseded pre-hardening functions
-- (Ponytail audit finding 7, 2026-12-01).
--
-- STATUS: prepared in the repo only. NOT applied to the live project;
-- applying it is Pipe's separate call.
--
-- The 2026-09-14 functions below were replaced by the atomic
-- node_key_validate_grant / node_key_consume_grant pair in the
-- 2026-09-15 hardening, but were never dropped. One of them,
-- node_key_redeem_grant, inserts a redemption for an arbitrary user_id
-- with no grant check at all: a latent gate bypass if any future code
-- path (or a partial revert) ever calls it again. The 2026-09-15
-- migration revoked their execute grants from public, so today only the
-- service role can reach them; this removes them outright.
--
-- No-caller proof (run 2026-12-01 against the whole tree, excluding the
-- defining migrations): the only node_key_* RPC names referenced by
-- supabase/functions, client JS, and scripts are
-- node_key_validate_grant, node_key_consume_grant, node_key_status, and
-- node_key_rate_limit_check. A full-tree grep for node_key_redeem,
-- node_key_store_grant, and node_key_claim_grant outside the
-- 2026-09-14/15 migrations returns nothing.
--
-- Deliberately KEPT (live callers in redeem-node-key):
--   node_key_status(uuid, timestamptz, timestamptz)
--   node_key_rate_limit_check(text, integer, integer)

drop function if exists public.node_key_redeem(text);
drop function if exists public.node_key_store_grant(text, text);
drop function if exists public.node_key_claim_grant(text, uuid);
drop function if exists public.node_key_redeem_grant(text, uuid);
