import { createServiceClient } from "./supabase";
import type { Game } from "./types";

export interface SeasonMember {
  id: string;
  name: string;
  bought_in: boolean;
}

/**
 * The pick columns every view actually reads.
 *
 * `picks` is the one table that grows all season, and it is read in full on
 * every render, so its row width is on the critical path. `select *` was also
 * shipping `overridden_at` and `updated_at`, which nothing renders.
 */
export interface SeasonPick {
  id: string;
  member_id: string;
  game_id: string;
  picked_abbr: string;
  overridden_by: string | null;
}

/** A member's running season record, as Postgres counted it. */
export interface MemberScore {
  correct: number;
  played: number;
}

/** Everything a page needs, fetched once. */
export interface SeasonData {
  season: number;
  seasonType: number;
  /**
   * The week `picks` covers. Only one week is loaded, so a view asked about a
   * different week has nothing to answer with — weekViewFrom and gridViewFrom
   * assert on this rather than quietly rendering an empty page.
   */
  week: number;
  games: Game[];
  /** ONLY the picks for `week`. Season totals live in `scores`. */
  picks: SeasonPick[];
  members: SeasonMember[];
  /** memberId -> season record. Absent members have simply not picked yet. */
  scores: Map<string, MemberScore>;
}

const PAGE = 1000;

/**
 * Read a whole table, in pages.
 *
 * PostgREST answers an unbounded select with at most 1000 rows and says
 * nothing about the rest. The pool crossed that line at 1099 picks, and the
 * app quietly stopped seeing the newest ones — picks saved, then vanished on
 * reload, and scoring and backups were being computed from a truncated set.
 * Never select a growing table without paging it.
 *
 * The pages go out together rather than one after another. Serial paging cost
 * a round trip per 1000 rows on the critical path of every render; once picks
 * passed 3000 that was four of them, and most of why a tab click sat for two
 * seconds. The first page asks for an exact count, so the rest can be
 * requested at once instead of discovered one reply at a time.
 *
 * The table must have an `id` column and `columns` must include it: `id` is
 * the paging tiebreaker and the key used to merge the parallel pages. The two
 * tables without one, `guardianships` and anything else keyed by a composite,
 * are read by lib/backup.ts's own loop instead.
 *
 * `pageSize` exists so the multi-page path can be exercised against a real
 * PostgREST without seeding thousands of rows. Production never passes it.
 */
export async function fetchAll<T>(
  table: string,
  columns = "*",
  orderBy = "id",
  pageSize = PAGE
): Promise<T[]> {
  const supabase = createServiceClient();

  // `id` breaks ties so the ordering is total. Ordering by a non-unique column
  // alone (games by kickoff_at, several games sharing a slot) leaves row order
  // undefined between pages, which can duplicate one row and drop another.
  const page = (from: number) =>
    supabase
      .from(table)
      .select(columns)
      .order(orderBy, { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);

  const first = await supabase
    .from(table)
    .select(columns, { count: "exact" })
    .order(orderBy, { ascending: true })
    .order("id", { ascending: true })
    .range(0, pageSize - 1);

  if (first.error) throw new Error(`${table}: ${first.error.message}`);
  const firstRows = (first.data ?? []) as T[];
  const total = first.count ?? firstRows.length;
  if (total <= firstRows.length) return firstRows;

  const rest = await Promise.all(
    Array.from({ length: Math.ceil(total / pageSize) - 1 }, (_, i) =>
      page(pageSize * (i + 1))
    )
  );

  const byId = new Map<string, T>();
  for (const row of firstRows) byId.set((row as { id: string }).id, row);
  for (const r of rest) {
    if (r.error) throw new Error(`${table}: ${r.error.message}`);
    for (const row of (r.data ?? []) as T[]) {
      byId.set((row as { id: string }).id, row);
    }
  }

  // A row inserted between the count and the parallel pages shifts the offsets
  // under us, which can leave a gap. Rare, and it would show as somebody's
  // pick missing — the exact failure that paging was added to stop — so prove
  // the read is whole and fall back to a serial pass if it isn't.
  if (byId.size < total) {
    console.warn(
      `[fetchAll] ${table}: got ${byId.size} of ${total} rows; re-reading serially`
    );
    return fetchAllSerially<T>(table, columns, orderBy, pageSize);
  }

  return [...byId.values()];
}

/** The slow, race-free path: each page asked for only once the last arrived. */
async function fetchAllSerially<T>(
  table: string,
  columns: string,
  orderBy: string,
  pageSize = PAGE
): Promise<T[]> {
  const supabase = createServiceClient();
  const out: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .order(orderBy, { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < pageSize) return out;
  }
}

/** How long after kickoff a game still counts as "now". NFL games run ~3h15m. */
export const GAME_WINDOW_MS = 4.5 * 60 * 60 * 1000;

/**
 * Season totals for every member, in one small read.
 *
 * Fifty rows at the outside (25 members x regular season and playoffs), so it
 * needs no paging — but ask for the count anyway and refuse to carry on if
 * the read came back short. A silently truncated score table would show up as
 * people's records quietly dropping, which is a worse bug than an error page.
 */
async function loadScores(): Promise<
  Array<{ member_id: string; season: number; season_type: number } & MemberScore>
> {
  const { data, error, count } = await createServiceClient()
    .from("member_season_scores")
    .select("member_id, season, season_type, correct, played", { count: "exact" });
  if (error) throw new Error(`member_season_scores: ${error.message}`);
  const rows = (data ?? []) as Array<
    { member_id: string; season: number; season_type: number } & MemberScore
  >;
  if (count !== null && rows.length < count) {
    throw new Error(
      `member_season_scores: short read, ${rows.length} of ${count} rows`
    );
  }
  return rows;
}

/**
 * The picks for one week, found by joining through games.
 *
 * Filtering on the embedded `games.week` rather than on a list of game ids is
 * what lets this run alongside the games query instead of after it: a page
 * that already knows its week (every tab link carries one) gets the whole
 * render in a single round trip.
 */
async function loadWeekPicks(week: number): Promise<SeasonPick[]> {
  const { data, error, count } = await createServiceClient()
    .from("picks")
    .select(
      "id, member_id, game_id, picked_abbr, overridden_by, games!inner(week)",
      { count: "exact" }
    )
    .eq("games.week", week);

  if (error) throw new Error(`picks(week ${week}): ${error.message}`);
  const rows = (data ?? []) as Array<SeasonPick & { games?: unknown }>;

  // 25 members x at most 16 games is nowhere near PostgREST's 1000-row
  // ceiling, but this is the read that silently truncated once before, so
  // check rather than assume.
  if (count !== null && rows.length < count) {
    throw new Error(
      `picks(week ${week}): short read, ${rows.length} of ${count} rows`
    );
  }

  // Drop the join artefact so nothing downstream sees a shape it didn't ask for.
  return rows.map(({ games: _join, ...pick }) => pick);
}

/**
 * One round trip for everything a page renders.
 *
 * This used to pull the entire picks table — every pick anyone had made all
 * season — so the server could add them into 25 season records. That read
 * grew every Sunday and was the single largest cost in a page load.
 *
 * Now Postgres does the summing (member_season_scores) and only the week on
 * screen is fetched in full, which is also the only week that can still
 * change: savePick refuses a pick once a game has kicked off, so every
 * earlier week is frozen.
 *
 * Pass `requestedWeek` when the URL already names one — every tab link does —
 * and all four reads go out together. Without it the current week has to be
 * worked out from the games first, which costs a second round trip.
 */
export async function loadSeasonData(requestedWeek?: number): Promise<SeasonData> {
  if (requestedWeek !== undefined) {
    const [games, members, scoreRows, picks] = await Promise.all([
      fetchAll<Game>("games", "*", "kickoff_at"),
      fetchAll<SeasonMember>("members", "id, name, bought_in", "name"),
      loadScores(),
      loadWeekPicks(requestedWeek),
    ]);
    return assemble(games, members, scoreRows, picks, requestedWeek);
  }

  const [games, members, scoreRows] = await Promise.all([
    fetchAll<Game>("games", "*", "kickoff_at"),
    fetchAll<SeasonMember>("members", "id, name, bought_in", "name"),
    loadScores(),
  ]);

  const week = currentWeekOf({ games: seasonGames(games) } as SeasonData);
  return assemble(games, members, scoreRows, await loadWeekPicks(week), week);
}

/** The latest season in the table, and the games belonging to it. */
function seasonOf(games: Game[]) {
  const season =
    games.reduce((m, g) => Math.max(m, g.season), 0) || new Date().getFullYear();
  const seasonType = games.find((g) => g.season === season)?.season_type ?? 2;
  return { season, seasonType };
}

function seasonGames(games: Game[]): Game[] {
  const { season, seasonType } = seasonOf(games);
  return games.filter((g) => g.season === season && g.season_type === seasonType);
}

function assemble(
  games: Game[],
  members: SeasonMember[],
  scoreRows: Array<
    { member_id: string; season: number; season_type: number } & MemberScore
  >,
  picks: SeasonPick[],
  week: number
): SeasonData {
  const { season, seasonType } = seasonOf(games);
  const inSeason = games.filter(
    (g) => g.season === season && g.season_type === seasonType
  );

  // The view is keyed by season as well as member, so take only this season's
  // row — a playoff total must not be folded into the regular-season record.
  const scores = new Map<string, MemberScore>();
  for (const row of scoreRows) {
    if (row.season !== season || row.season_type !== seasonType) continue;
    scores.set(row.member_id, { correct: row.correct, played: row.played });
  }

  // The week query filtered on week alone; make sure nothing from another
  // season slipped in alongside it.
  const weekGameIds = new Set(
    inSeason.filter((g) => g.week === week).map((g) => g.id)
  );

  return {
    season,
    seasonType,
    week,
    games: inSeason,
    picks: picks.filter((p) => weekGameIds.has(p.game_id)),
    members,
    scores,
  };
}

/**
 * Only one week of picks is loaded, so asking a view about another week would
 * render an empty page that looks like "nobody has picked yet". Fail loudly.
 */
export function assertWeekLoaded(data: SeasonData, week: number, who: string) {
  if (week !== data.week) {
    throw new Error(
      `${who}: asked for week ${week} but week ${data.week} is loaded. ` +
        `Pass the week to loadSeasonData().`
    );
  }
}

/** A member's season record, or 0-0 if they have not picked. */
export function scoreOf(data: SeasonData, memberId: string): MemberScore {
  return data.scores.get(memberId) ?? { correct: 0, played: 0 };
}

/**
 * Which week is "now". A game that kicked off in the last few hours anchors
 * it — the last game of the week most of all. Otherwise the week of the next
 * kickoff, or the latest week we have.
 */
export function currentWeekOf(data: SeasonData, now = Date.now()): number {
  const started = data.games.filter((g) => new Date(g.kickoff_at).getTime() <= now);
  const recent = started[started.length - 1];
  if (recent && now - new Date(recent.kickoff_at).getTime() < GAME_WINDOW_MS) {
    return recent.week;
  }
  const upcoming = data.games.find((g) => new Date(g.kickoff_at).getTime() > now);
  if (upcoming) return upcoming.week;
  return data.games.reduce((m, g) => Math.max(m, g.week), 1);
}

export function maxWeekOf(data: SeasonData, atLeast = 1): number {
  return data.games.reduce((m, g) => Math.max(m, g.week), atLeast);
}

/**
 * How long a game that kicked off but never went final stays worth asking
 * ESPN about. Generous on purpose: the point is that somebody opening the app
 * days later still repairs it. A game abandoned outright stops being chased
 * after a week rather than forever.
 */
const UNFINISHED_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether anything in this week could have changed at ESPN since we last
 * looked. If not, there's no reason to spend a round trip and an ESPN call on
 * the request path.
 *
 * This used to stop caring 4.5 hours after kickoff, on the theory that the
 * game must be over by then. It is — but "over" and "recorded as over" are
 * different things, and nobody in a family pool is opening the app between
 * 11:30pm and 12:50am to be the one who triggers the write. Sunday and Monday
 * night finals sat stale until the next morning's cron, because the only
 * window that could have fixed them closed while everyone was asleep.
 *
 * A game past kickoff and still not final now keeps qualifying, so the first
 * person to look in the morning repairs it and the daily cron becomes the
 * backstop instead of the only hope. The cost is bounded whatever happens:
 * syncIfStale permits one ESPN call per 55 seconds across the whole pool.
 */
export function weekNeedsRefresh(data: SeasonData, week: number, now = Date.now()): boolean {
  const soon = 15 * 60 * 1000;
  return data.games.some((g) => {
    if (g.week !== week || g.is_final) return false;
    const dt = now - new Date(g.kickoff_at).getTime();
    return dt > -soon && dt < UNFINISHED_LIMIT_MS;
  });
}
