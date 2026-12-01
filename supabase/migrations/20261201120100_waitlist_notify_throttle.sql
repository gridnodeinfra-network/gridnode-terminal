-- GRID//NODE waitlist: throttle signup notifications + basic email
-- format check (Ponytail audit finding 13, 2026-12-01).
--
-- Before this migration every waitlist INSERT emailed the submitted
-- address to the founder via Resend. The anon insert policy accepts
-- direct REST calls with the public key (the client honeypot does not
-- apply), so a loop inserting junk addresses burned Resend quota and
-- buried real signups.
--
-- Throttle: the trigger now sends only on round-number totals (every
-- 25 signups). This needs no extra state: the count the function
-- already computes IS the state, and count(*) under the insert that
-- just landed cannot skip a multiple of 25 without landing on it.
-- Behavior change to note: the founder no longer gets one email per
-- signup; the milestone email still names the newest signup's address,
-- and every signup remains in the table (service-role readable).
--
-- Format: a basic email shape check joins the existing length check,
-- enforced as a table CHECK so it binds every writer, not just REST.

alter table public.waitlist
  drop constraint if exists waitlist_email_format;
alter table public.waitlist
  add constraint waitlist_email_format
  check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$');

create or replace function public.notify_waitlist_signup()
returns trigger
language plpgsql
security definer
set search_path = public, private, net
as $$
declare
  api_key text;
  total int;
begin
  select count(*) into total from public.waitlist;
  if total % 25 <> 0 then
    return new;
  end if;
  select resend_api_key into api_key from private.notify_config where id = 1;
  if api_key is null then
    return new;
  end if;
  perform net.http_post(
    url := 'https://api.resend.com/emails',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || api_key,
      'Content-Type', 'application/json'
    ),
    body := jsonb_build_object(
      'from', 'GRID//NODE <auth@gridnode.network>',
      'to', jsonb_build_array('gridnodenet@gmail.com'),
      'subject', 'GRID//NODE waitlist milestone (' || total || ' total)',
      'text', 'The GRID//NODE waitlist just reached ' || total || ' signups.' || chr(10) || chr(10)
        || 'Newest email: ' || new.email || chr(10)
        || 'Joined (UTC): ' || new.created_at || chr(10)
        || 'Waitlist total: ' || total
    )
  );
  return new;
end $$;
