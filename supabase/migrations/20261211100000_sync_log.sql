-- A record of every score sync, so "the Sunday night game was still stale"
-- stops being a feeling and becomes a row with a timestamp on it.
--
-- sync_state keeps one last_score_sync_at that each sync overwrites, which is
-- enough to throttle ESPN calls and useless for answering when a score
-- actually landed, what triggered it, or which week it covered. email_log
-- earned its keep the same way in October.
--
-- `stale_games` is the column that matters: games whose kickoff is well past
-- but that ESPN still has not marked final. If that number is non-zero after
-- a sync, the sync did not cover the week it needed to.
create table sync_log (
  id            uuid primary key default gen_random_uuid(),
  at            timestamptz not null default now(),
  -- 'cron' (the daily job), 'page' (a visitor's render), 'admin' (manual).
  trigger       text not null,
  -- What the sync asked ESPN for. Null when it failed before deciding.
  season        integer,
  season_type   integer,
  week          integer,
  -- Rows returned by ESPN and upserted.
  games_synced  integer,
  -- Games past kickoff by a wide margin and still not final, after this sync.
  stale_games   integer,
  ok            boolean not null default true,
  detail        text
);

create index sync_log_at_idx on sync_log (at desc);

alter table sync_log enable row level security;

grant select, insert, update, delete on public.sync_log to service_role;
revoke all on public.sync_log from anon, authenticated;
