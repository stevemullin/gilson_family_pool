-- Season totals, summed by Postgres instead of by the browser-facing server.
--
-- Every page render was reading the whole picks table — 3594 rows by week 14,
-- and growing every Sunday — for no reason beyond adding them up into 25
-- season records. Postgres can do that sum far more cheaply than PostgREST
-- can serialise the rows and Node can loop over them, and it keeps the answer
-- exact: this is recomputed per request, so nothing can go stale.
--
-- Scoring must stay identical to pointsFor() in lib/scoring.ts:
--   played  = picks on games that are final
--   correct = those where the pick matches a non-null winner
-- `winner_abbr` is NULL on an NFL tie, so a tie scores for nobody. The test
-- in lib/scoring.ts compares this view against the TypeScript implementation
-- row for row; if you change one, change both.
--
-- Grouped by season and season_type so a playoff run (season_type 3) totals
-- separately from the regular season, the way the app already filters games.
-- Members with no picks are simply absent; callers default them to 0-0.
create view member_season_scores
  with (security_invoker = true)
as
select
  p.member_id,
  g.season,
  g.season_type,
  count(*) filter (where g.is_final) as played,
  count(*) filter (
    where g.is_final
      and g.winner_abbr is not null
      and g.winner_abbr = p.picked_abbr
  ) as correct
from picks p
join games g on g.id = p.game_id
group by p.member_id, g.season, g.season_type;

-- Same posture as every other relation here: server-side service role only.
grant select on public.member_season_scores to service_role;
revoke all on public.member_season_scores from anon, authenticated;
