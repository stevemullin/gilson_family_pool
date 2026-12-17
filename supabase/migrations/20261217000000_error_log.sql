-- Server exceptions, with the digest Next.js prints on the error page.
--
-- "Application error: a server-side exception has occurred. Digest: 160841351"
-- is all a player can tell you, and the message behind it lives only in
-- Vercel's runtime logs, which are short-lived and awkward to catch in the
-- moment. Next computes that digest as a hash of the message plus the stack,
-- so lib/error-log.ts recomputes it the same way and stores it here: a
-- screenshot of the error maps to the row that explains it.
create table error_log (
  id         uuid primary key default gen_random_uuid(),
  at         timestamptz not null default now(),
  -- Matches the "Digest:" line on the error page. Not unique: the same fault
  -- recurring is exactly what we want to be able to count.
  digest     text,
  -- Which render failed, e.g. '/', '/week/[n]', 'getSession'.
  route      text not null,
  message    text,
  stack      text,
  -- Whose session hit it, when that is known. Null for logged-out renders.
  member_id  uuid references members(id) on delete set null,
  detail     text
);

create index error_log_at_idx on error_log (at desc);
create index error_log_digest_idx on error_log (digest);

alter table error_log enable row level security;

grant select, insert, update, delete on public.error_log to service_role;
revoke all on public.error_log from anon, authenticated;
